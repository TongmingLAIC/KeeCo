import type { PersonalApplication } from '../../../composition/slots/personal.application.js';

export default {
  order: 80,
  value: {
    domain: 'whiteboard',
    destination: '本机白板选区',
    policyAliases: true
  } satisfies PersonalApplication
};
