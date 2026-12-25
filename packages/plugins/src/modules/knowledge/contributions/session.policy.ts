import type { SessionPolicy } from '../../../composition/session-policy.js';

export default {
  order: 10,
  value: {
    module: 'knowledge',
    lookup: {
      local: {
        match: /知识库|\bknowledge base\b/iu,
        tools: ['knowledge.search', 'knowledge.sources.read']
      },
      question: {
        tool: 'knowledge.search',
        key: 'knowledge',
        instructions:
          'Does the user ask to consult their internal knowledge base? Exclude public web searches, editing supplied text and any forbidden source.'
      }
    }
  } satisfies SessionPolicy
};
