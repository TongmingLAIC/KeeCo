import { meetingSessionOwnedTools } from '../tool-contract.js';
import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 0,
  value: { module: 'meeting', internal: meetingSessionOwnedTools } satisfies SessionPolicy
};
