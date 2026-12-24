import { Service, type Context } from '@keeco/cordis';
import type { PluginObject } from '@keeco/plugin-metadata';
import { WebSearchService, type WebSearchOptions } from './service.js';
declare module '@keeco/cordis' {
  interface Context {
    websearch: WebSearchHost;
  }
}
export class WebSearchHost extends Service {
  readonly service: WebSearchService;
  constructor(ctx: Context, options: WebSearchOptions) {
    super(ctx, 'websearch');
    this.service = new WebSearchService(options);
  }
}
export function createWebSearchPlugin(options: WebSearchOptions): PluginObject {
  return {
    name: 'keeco-websearch',
    session: {
      capabilities: ['web.search', 'web.fetch'],
      plugin: {
        name: 'websearch-session',
        inject: ['sessionCapabilities'],
        apply(ctx) {
          const host = ctx.get('sessionCapabilities') as {
            register(
              context: import('@keeco/cordis').Context,
              capabilities: readonly string[]
            ): void;
          };
          host.register(ctx, ['web.search', 'web.fetch']);
        }
      }
    },
    apply(ctx) {
      const host = new WebSearchHost(ctx, options);
      ctx.effect(() => () => host.service.close());
    }
  };
}
