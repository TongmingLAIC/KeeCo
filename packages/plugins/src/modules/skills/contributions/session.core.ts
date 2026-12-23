import type { CoreSessionTools } from '../../../composition/slots/session.core.js';

export default {
  order: 50,
  value: [
    {
      order: 50,
      ids: ['skill.read', 'skill.list_installed', 'skill-hub.search', 'skill-hub.request_install']
    }
  ] satisfies CoreSessionTools[]
};
