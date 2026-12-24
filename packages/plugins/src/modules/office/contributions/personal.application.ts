import type { PersonalApplication } from '../../../composition/slots/personal.application.js';

export default {
  order: 40,
  value: {
    domain: 'documents',
    destination: '本机个人文档与模板',
    policyAliases: true
  } satisfies PersonalApplication
};
