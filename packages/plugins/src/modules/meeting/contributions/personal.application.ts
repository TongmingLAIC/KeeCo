import type { PersonalApplication } from '../../../composition/slots/personal.application.js';

export default {
  order: 90,
  value: {
    domain: 'meeting',
    destination: '本机会议记录',
    policyAliases: true
  } satisfies PersonalApplication
};
