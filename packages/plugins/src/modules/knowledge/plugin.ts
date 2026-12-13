import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { KnowledgeService } from '@keeco/knowledge';
import type { StorageEngine } from '@keeco/storage';
import { ownBuiltinTools } from '../owned-tools.js';
import { knowledgeTools } from './tools.js';
import type { BuiltinToolContribution } from '../types.js';
import type { CapabilityPermissionPort } from '@keeco/plugin-permissions';

declare module '@keeco/cordis' {
  interface Context {
    knowledge: KnowledgeHost;
  }
}

/** The Cordis-owned knowledge service surface (`ctx.knowledge`). */
export class KnowledgeHost extends Service {
  readonly service: KnowledgeService;
  readonly tools: readonly BuiltinToolContribution[];

  constructor(ctx: Context, options: KnowledgePluginOptions) {
    super(ctx, 'knowledge');
    this.service = options.service;
    this.tools = ownBuiltinTools(
      ctx,
      knowledgeTools({
        engine: options.engine,
        permissions: options.permissions,
        knowledge: this.service
      })
    );
  }

  /** One ingestion lifecycle sweep; the durable worker owns the schedule. */
  pollIngestionProgress(limit = 50): Promise<number> {
    return this.service.pollIngestionProgress(limit);
  }
}

export interface KnowledgePluginOptions {
  readonly engine: StorageEngine;
  readonly permissions: CapabilityPermissionPort;
  /** An already-constructed service; construction itself is module-owned. */
  readonly service: KnowledgeService;
  /** Host diagnostics sink; absent means poll failures stay silent by design. */
  readonly onPollError?: (error: unknown) => void;
}

export const KNOWLEDGE_PLUGIN_NAME = 'keeco-knowledge';

/**
 * Knowledge lifecycle poller (legacy 30s RunProgressPoller sweep, limit 50).
 * The interval belongs to the fiber that created it, so shutdown cannot leave
 * a timer behind; a host without configuration still polls (a null engine
 * sweeps nothing).
 */
export function createKnowledgePlugin(options: KnowledgePluginOptions): Plugin.Object {
  return {
    name: KNOWLEDGE_PLUGIN_NAME,
    apply(ctx) {
      const host = new KnowledgeHost(ctx, options);
      ctx.effect(() => {
        let polling: Promise<unknown> | null = null;
        const timer = setInterval(() => {
          if (polling) return;
          polling = host
            .pollIngestionProgress(50)
            .catch((error: unknown) => {
              options.onPollError?.(error);
            })
            .finally(() => {
              polling = null;
            });
        }, 30_000);
        timer.unref();
        return async () => {
          clearInterval(timer);
          if (polling) await polling;
        };
      }, 'knowledge-poll-tick');
    }
  };
}
