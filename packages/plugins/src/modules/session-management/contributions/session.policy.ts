import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 20,
  value: {
    module: 'session-management',
    lookup: {
      local: {
        match: /会话|聊天记录|对话记录|\b(?:sessions?|chat history)\b/iu,
        tools: ['session.search', 'session.messages.read']
      },
      report: ['session.search', 'session.messages.read'],
      question: {
        tool: 'session.search',
        key: 'history',
        instructions:
          'Does the user ask to consult a previous conversation? A reference to time alone is insufficient. Exclude any source the user forbids.'
      }
    }
  } satisfies SessionPolicy
};
