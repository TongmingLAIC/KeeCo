import type { PluginObject } from '@keeco/plugin-metadata';

import type { ProducerActivations, ProducerId } from '../composition/slots/personal.producer.js';

declare module '@keeco/cordis' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Merge only the activations declared by shipped producers into Cordis.
  interface Context extends ProducerActivations {}
}

export function createProducerPlugin(
  name: ProducerId,
  capabilities: readonly string[],
  instructions: string,
  activate: (signal: AbortSignal) => () => Promise<void>,
  sessionConfig?: PluginObject['Config'],
  initiallyVisible: readonly string[] = []
): PluginObject {
  return {
    name: `keeco-${name}`,
    provide: [name],
    apply(ctx) {
      const controller = new AbortController();
      const close = activate(controller.signal);
      ctx.provide(name, { signal: controller.signal, available: true as const });
      ctx.effect(() => () => {
        controller.abort();
        return close();
      });
    },
    session: {
      capabilities,
      plugin: {
        name: `${name}-session`,
        ...(sessionConfig ? { Config: sessionConfig } : {}),
        inject: ['sessionCapabilities', 'systemPrompt'],
        apply(ctx) {
          const host = ctx.get('sessionCapabilities')!;
          host.register(ctx, capabilities, { initiallyVisible });
          ctx.systemPrompt.section({
            name: `${name}:workflow`,
            order: ctx.systemPrompt.getSectionOrder('MCP_SERVERS'),
            interpolate: false,
            text: instructions
          });
        }
      }
    }
  };
}
