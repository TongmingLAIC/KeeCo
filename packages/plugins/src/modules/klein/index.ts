import { createProducerPlugin } from '../producer-plugin.js';
import type { ProducerActivation } from '../../composition/slots/personal.producer.js';

declare module '../../composition/slots/personal.producer.js' {
  interface ProducerActivations {
    klein: ProducerActivation;
  }
}

export function createKleinPlugin(
  capabilities: readonly string[],
  instructions: string,
  activate: Parameters<typeof createProducerPlugin>[3]
): ReturnType<typeof createProducerPlugin> {
  return createProducerPlugin('klein', capabilities, instructions, activate, undefined, [
    'klein.inspect',
    'klein.draft'
  ]);
}
