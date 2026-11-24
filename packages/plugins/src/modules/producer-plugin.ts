import type { Context } from '@keeco/cordis';
import type { PluginObject } from '@keeco/plugin-metadata';

/** Each activation owns its cancellation signal. A later enable cannot revive an old call. */
declare module '@keeco/cordis' {
  interface Context {
    'knowledge-subscription': ProducerService;
    klein: ProducerService;
    appweave: ProducerService;
  }
}

interface ProducerService {
  readonly signal: AbortSignal;
  /** Read by a UI projection to show the producer's browser contributions while it runs. */
  readonly available: true;
}

export function createProducerPlugin(
  name: 'klein' | 'knowledge-subscription' | 'appweave',
  capabilities: readonly string[],
  instructions: string,
  activate: () => () => Promise<void>,
  sessionConfig?: PluginObject['Config'],
  initiallyVisible: readonly string[] = []
): PluginObject {
  return {
    name: `keeco-${name}`,
    provide: [name],
    apply(ctx) {
      const controller = new AbortController();
      const close = activate();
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
          const host = ctx.get('sessionCapabilities') as {
            register(
              ctx: Context,
              ids: readonly string[],
              options: { initiallyVisible: readonly string[] }
            ): void;
          };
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
