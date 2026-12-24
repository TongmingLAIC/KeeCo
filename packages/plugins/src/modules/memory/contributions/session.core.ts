import type { CoreSessionTools } from '../../../composition/slots/session.core.js';

export default {
  order: 60,
  value: [{ order: 60, ids: ['memory.read', 'memory.write'] }] satisfies CoreSessionTools[]
};
