import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 50,
  value: {
    module: 'notifications',
    lookup: {
      local: {
        match: /(?:我的|未读|最近|查看|看看|本机)通知|\b(?:my|unread|recent) notifications\b/iu,
        tools: ['notifications.read']
      }
    }
  } satisfies SessionPolicy
};
