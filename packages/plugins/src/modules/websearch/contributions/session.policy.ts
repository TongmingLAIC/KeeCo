import type { SessionPolicy } from '../../../composition/session-policy.js';
import { WebSearchError } from '@keeco/websearch/types';

export default {
  order: 80,
  value: {
    module: 'websearch',
    nativeFailure(error) {
      if (error instanceof WebSearchError) return { code: error.code, message: error.message };
    },
    start: ['web.search', 'web.fetch'],
    script: ['web.search', 'web.fetch'],
    lookup: { search: ['web.search', 'web.fetch'], fetch: ['web.fetch'] }
  } satisfies SessionPolicy
};
