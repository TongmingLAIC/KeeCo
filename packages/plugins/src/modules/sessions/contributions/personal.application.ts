import type { PersonalApplication } from '../../../composition/slots/personal.application.js';

export default {
  order: 110,
  value: {
    domain: 'sessions',
    destination: '本机会话与消息',
    policyAliases: true
  } satisfies PersonalApplication
};
