import { OFFICE_PACKAGE_KEY, OFFICE_COMPONENT_KEY } from '../package-identity.js';
import type { CatalogDetails } from '../../../composition/slots/catalog.details.js';
import { hostedSkillPresentation } from '@keeco/contracts';
import { OPERATIONS, officeSkillDefinitions } from '../entry.js';
export default {
  order: 0,
  value: [
    {
      packageKey: '@keeco/plugins/documents',
      sealedAliases: {
        component: OFFICE_COMPONENT_KEY,
        packages: [OFFICE_PACKAGE_KEY, 'keeco.office']
      },
      contents: {
        tools: OPERATIONS,
        skills: officeSkillDefinitions.map((skill) => ({
          ...hostedSkillPresentation(skill),
          instruction: skill.instruction
        }))
      }
    }
  ] satisfies CatalogDetails[]
};
