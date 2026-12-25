import type { PersonalApplication } from '../../../../composition/slots/personal.application.js';

export default {
  order: 60,
  value: { domain: 'calendar', destination: '本机系统日历' } satisfies PersonalApplication
};
