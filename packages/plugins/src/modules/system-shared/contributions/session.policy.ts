import type { SessionPolicy } from '../../../composition/session-policy.js';
import { localPathSearchId } from '../desktop-file-copy.js';

export default {
  order: 0,
  value: {
    module: 'desktop-files',
    roles: [{ id: localPathSearchId, sessionRole: 'localPathSearch' }]
  } satisfies SessionPolicy
};
