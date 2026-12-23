import type { PersonalApplication } from '../../../composition/slots/personal.application.js';

export default {
  order: 100,
  value: {
    domain: 'agenda',
    destination: (capability) =>
      ['agenda.events.update', 'agenda.events.delete'].includes(capability)
        ? '已授权的外部日历'
        : '本机个人日程',
    policyAliases: true
  } satisfies PersonalApplication
};
