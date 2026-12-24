import { knowledgeSessionConfig } from '@keeco/contracts';
import { createProducerPlugin } from '../producer-plugin.js';
import type { ProducerActivation } from '../../composition/slots/personal.producer.js';

declare module '../../composition/slots/personal.producer.js' {
  interface ProducerActivations {
    'knowledge-subscription': ProducerActivation;
  }
}

export function createKnowledgeSubscriptionPlugin(
  capabilities: readonly string[],
  instructions: string,
  activate: Parameters<typeof createProducerPlugin>[3]
): ReturnType<typeof createProducerPlugin> {
  return createProducerPlugin(
    'knowledge-subscription',
    capabilities,
    instructions,
    activate,
    knowledgeSessionConfig
  );
}
