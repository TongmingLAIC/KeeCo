import type { PersonalApplication } from '../../../composition/slots/personal.application.js';

export default {
  order: 10,
  value: {
    domain: 'knowledge-subscription',
    destination: '当前会话的知识简报与媒体',
    producer: true
  } satisfies PersonalApplication
};
