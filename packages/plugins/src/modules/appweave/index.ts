import { createProducerPlugin } from '../producer-plugin.js';

export function createAppWeavePlugin(
  capabilities: readonly string[],
  instructions: string,
  activate: () => () => Promise<void>
): ReturnType<typeof createProducerPlugin> {
  return createProducerPlugin('appweave', capabilities, instructions, activate);
}
