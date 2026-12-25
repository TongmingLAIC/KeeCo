import type { SessionPolicy } from '../../../../composition/session-policy.js';

export default {
  order: 40,
  value: {
    module: 'desktop-contacts',
    lookup: {
      local: {
        prepare: true,
        match: /通讯录|联系人|\b(?:contacts?|address book|phone number)\b/iu,
        tools: ['os.contacts.list']
      }
    }
  } satisfies SessionPolicy
};
