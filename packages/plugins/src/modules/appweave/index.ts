import { createProducerPlugin } from '../producer-plugin.js';
import type { ProducerActivation } from '../../composition/slots/personal.producer.js';

declare module '../../composition/slots/personal.producer.js' {
  interface ProducerActivations {
    appweave: ProducerActivation;
  }
}

export function createAppWeavePlugin(
  capabilities: readonly string[],
  instructions: string,
  activate: Parameters<typeof createProducerPlugin>[3]
): ReturnType<typeof createProducerPlugin> {
  return createProducerPlugin('appweave', capabilities, instructions, activate);
}
