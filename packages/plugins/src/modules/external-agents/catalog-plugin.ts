import type {} from './kimi-work-library.js';
import type { Plugin } from '@keeco/cordis';
import { NativeAgentCatalogLinks } from './catalog-links.js';
import { DesktopExternalAgentLibrary } from './library.js';
import type { DesktopExternalAgentLibrary as AgentLibraryPort } from '../../libraries/external-protocol.js';
import { CodexNativeLibrary } from './codex-library.js';
import { ZCodeNativeLibrary } from './zcode-library.js';
import { NativeAcpLibrary } from './native-acp-library.js';
import { OpenClawNativeLibrary } from './openclaw-library.js';
import { WorkBuddyNativeLibrary } from './workbuddy-library.js';
import { DeepSeekNativeLibrary } from './deepseek-library.js';
import type { ExternalAgentProvider } from '@keeco/contracts';

export interface NativeAgentCatalog {
  library: Pick<DesktopExternalAgentLibrary, 'read' | 'history'>;
  links: Pick<
    NativeAgentCatalogLinks,
    'sources' | 'history' | 'freezeHistory' | 'linkObservedSession'
  >;
}
declare module '@keeco/cordis' {
  interface Context {
    nativeAgentCatalog: NativeAgentCatalog;
  }
}

/** One Cordis lifecycle, using the existing project/session owners. */
export function createNativeAgentCatalogPlugin(input: {
  db: ConstructorParameters<typeof NativeAgentCatalogLinks>[0];
  projects: ConstructorParameters<typeof NativeAgentCatalogLinks>[1];
  sessions: ConstructorParameters<typeof NativeAgentCatalogLinks>[2];
  workspaceId: string;
  nativeAcp?: Pick<
    import('./discovery.js').ExternalAgentConfigurations,
    'deepseek-harness' | 'openclaw' | 'hermes-agent' | 'cursor'
  >;
  library?: AgentLibraryPort;
  enabled?(provider: ExternalAgentProvider): boolean;
  ownedTurns?: ConstructorParameters<typeof NativeAgentCatalogLinks>[5];
  projectHistory?: ConstructorParameters<typeof NativeAgentCatalogLinks>[6];
}): Plugin.Object {
  return {
    name: 'keeco-native-agent-catalog',
    provide: ['nativeAgentCatalog'],
    async apply(ctx) {
      const library =
        input.library ??
        new DesktopExternalAgentLibrary(
          undefined,
          {
            codex: new CodexNativeLibrary(),
            cursor: new NativeAcpLibrary('cursor', undefined, input.nativeAcp?.cursor),
            'kimi-work': {
              read: () => ctx.kimiWorkLibrary.read(),
              history: (ref) => ctx.kimiWorkLibrary.history(ref)
            },
            workbuddy: new WorkBuddyNativeLibrary(),
            'deepseek-harness': new DeepSeekNativeLibrary(input.nativeAcp?.['deepseek-harness']),
            openclaw: new OpenClawNativeLibrary(input.nativeAcp?.openclaw),
            'hermes-agent': new NativeAcpLibrary(
              'hermes-agent',
              undefined,
              input.nativeAcp?.['hermes-agent']
            ),
            zcode: new ZCodeNativeLibrary()
          },
          ['workbuddy', 'claude-code']
        ); // Explicit metadata compatibility only.
      const ensureEnabled = (provider: ExternalAgentProvider) => {
        if (input.enabled && !input.enabled(provider))
          throw new Error('external_agent_plugin_disabled');
      };
      const guardedLibrary: NativeAgentCatalog['library'] = {
        async read(provider) {
          ensureEnabled(provider);
          const result = await library.read(provider);
          ensureEnabled(provider);
          return result;
        },
        async history(provider, ...args) {
          ensureEnabled(provider);
          const result = await library.history(provider, ...args);
          ensureEnabled(provider);
          return result;
        }
      };
      const links = new NativeAgentCatalogLinks(
        input.db,
        input.projects,
        input.sessions,
        input.workspaceId,
        guardedLibrary,
        input.ownedTurns,
        input.projectHistory
      );
      let closed = false;
      const pending = new Set<Promise<unknown>>();
      const own = async <T>(work: () => Promise<T>): Promise<T> => {
        if (closed) throw new Error('native_catalog_plugin_closed');
        const result = work();
        pending.add(result);
        try {
          return await result;
        } finally {
          pending.delete(result);
        }
      };
      ctx.effect(() => async () => {
        closed = true;
        await library.close();
        await Promise.allSettled(pending);
      });
      await links.initialize();
      ctx.provide('nativeAgentCatalog', {
        library: {
          read: (...args) => own(() => guardedLibrary.read(...args)),
          history: (...args) => own(() => guardedLibrary.history(...args))
        },
        links: {
          linkObservedSession: (...args) => own(() => links.linkObservedSession(...args)),
          sources: (...args) => own(() => links.sources(...args)),
          freezeHistory: (...args) => own(() => links.freezeHistory(...args)),
          history: (...args) => own(() => links.history(...args))
        }
      } satisfies NativeAgentCatalog);
    }
  };
}
