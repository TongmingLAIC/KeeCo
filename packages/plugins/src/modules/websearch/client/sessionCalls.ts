import type { CallPresentation } from '@keeco/shared/pluginUI/callPresentation';

export const websearchCalls: CallPresentation = {
  tools: {
    'web.search': { category: 'search', activity: 'search' },
    'web.fetch': { category: 'web' }
  }
};
