import type { CallPresentation, ToolMetadata } from '@keeco/shared/pluginUI/callPresentation';

// Legacy producer receipts can omit the outer error flag. Only line one is public.
const delivery: ToolMetadata = {
  failed: (value) => value?.status === 'incomplete',
  publicFailure: (name, error) =>
    name === 'ReportedToolFailure' && typeof error === 'string'
      ? error.split('\n', 1)[0]
      : undefined
};

export const knowledgeDeliveryCalls: CallPresentation = {
  tools: {
    'knowledge.brief': delivery,
    'knowledge.video': delivery
  }
};
