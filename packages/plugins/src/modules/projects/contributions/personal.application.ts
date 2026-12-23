import type { PersonalApplication } from '../../../composition/slots/personal.application.js';

export default {
  order: 120,
  value: {
    domain: 'projects',
    destination: '本机项目与代码',
    policyAliases: true
  } satisfies PersonalApplication
};
