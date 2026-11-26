import {
  authorizeMessagingAdapter,
  withMessagingAuthority,
  type CaptureMessagingInstallation
} from './authority.js';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import { ChannelError, type ChannelProvider } from './types.js';
import { GrantChannelCredentialsReader } from './credential-grant.js';
import type { ChannelCredentialsReader } from './credentials.js';
import { ChannelRegistry, type ChannelAdapter, type ChannelEventVerifier } from './registry.js';
import { InboundService, type InboundServiceOptions } from './inbound.js';
import type { OutboundDispatcher, OutboundEnqueueRequest } from './outbound.js';
import type { RunCompletionReconciler } from './completion.js';

declare module '@keeco/cordis' {
  interface Context {
    channelRegistry: ChannelRegistryHost;
    channels: ChannelsHost;
  }
}

export class ChannelRegistryHost extends Service {
  readonly registry = new ChannelRegistry();
  constructor(ctx: Context) {
    super(ctx, 'channelRegistry');
  }
}

export const channelRegistryPlugin: Plugin.Object = {
  name: 'keeco-channel-registry',
  apply(ctx) {
    new ChannelRegistryHost(ctx);
  }
};

/**
 * One channel provider, mounted only after `ctx.credentials` is up. Each
 * receive or send loads that provider's installation record from the service.
 */
export function createCredentialBackedChannelPlugin(
  provider: ChannelProvider,
  create: (credentials: ChannelCredentialsReader) => ChannelAdapter,
  capture?: CaptureMessagingInstallation
): Plugin.Object {
  return {
    name: `keeco-channel-${provider}`,
    inject: ['channelRegistry', 'credentials'],
    apply(ctx) {
      const reader = new GrantChannelCredentialsReader(ctx.credentials);
      const original = create(reader);
      const adapter = capture ? authorizeMessagingAdapter(original, reader, capture) : original;
      if (adapter.provider !== provider) {
        throw new ChannelError('channel_unavailable', 'Channel plugin provider does not match.');
      }
      createChannelAdapterPlugin(adapter).apply(ctx, {});
    }
  };
}

/** Individual providers can be unplugged without removing other providers. */
export function createChannelAdapterPlugin(adapter: ChannelAdapter): Plugin.Object {
  return {
    name: `keeco-channel-${adapter.provider}`,
    inject: ['channelRegistry'],
    apply(ctx) {
      const pending = new Set<Promise<unknown>>();
      let closing = false;
      const enter = <T>(work: () => Promise<T>): Promise<T> => {
        if (closing)
          return Promise.reject(
            new ChannelError('channel_unavailable', 'Channel plugin is closed')
          );
        const task = Promise.resolve().then(() =>
          withMessagingAuthority(
            {
              check: async () => {
                if (closing)
                  throw new ChannelError('channel_unavailable', 'Channel plugin is closed');
              }
            },
            work
          )
        );
        pending.add(task);
        void task.finally(() => pending.delete(task)).catch(() => {});
        return task;
      };
      const decoder = adapter.decoder;
      const verifier = decoder as typeof decoder & Partial<ChannelEventVerifier>;
      const guarded: ChannelAdapter = {
        provider: adapter.provider,
        ...(adapter.application ? { application: adapter.application } : {}),
        ...(adapter.capabilities ? { capabilities: adapter.capabilities } : {}),
        ...(decoder
          ? {
              decoder: {
                decode: (...args: Parameters<typeof decoder.decode>) =>
                  enter(() => decoder.decode(...args)),
                ...(typeof verifier?.verify === 'function'
                  ? {
                      verify: (...args: Parameters<ChannelEventVerifier['verify']>) =>
                        enter(() => verifier.verify!(...args))
                    }
                  : {})
              }
            }
          : {}),
        ...(adapter.sender
          ? {
              sender: {
                send: (...args) => enter(() => adapter.sender!.send(...args)),
                ...(adapter.sender.update
                  ? {
                      update: (
                        delivery: Parameters<NonNullable<typeof adapter.sender.update>>[0]
                      ) => enter(() => adapter.sender!.update!(delivery))
                    }
                  : {})
              }
            }
          : {})
      };
      const remove = ctx.channelRegistry.registry.register(guarded);
      ctx.effect(
        () => async () => {
          closing = true;
          remove();
          await Promise.allSettled([...pending]);
        },
        `channel-${adapter.provider}`
      );
    }
  };
}

export interface ChannelsPluginOptions {
  inbound: InboundServiceOptions;
  dispatcher: OutboundDispatcher | null;
  reconciler: RunCompletionReconciler | null;
  onError?: (phase: 'outbound' | 'reconcile', error: unknown) => void;
  /** Stop any in-process completion watcher after admitted ingress settles. */
  closeLauncher?: () => Promise<void>;
}

/** Owns inbound admission and non-overlapping durable delivery/recovery scans. */
export class ChannelsHost extends Service {
  readonly inbound: InboundService;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly timers: NodeJS.Timeout[] = [];
  private closing = false;
  private closePromise: Promise<void> | null = null;
  released = false;

  constructor(
    ctx: Context,
    readonly options: ChannelsPluginOptions
  ) {
    super(ctx, 'channels');
    const enter = <T>(work: () => Promise<T>) => this.enter(work);
    this.inbound = new (class extends InboundService {
      override admitChannel(...args: Parameters<InboundService['admitChannel']>) {
        return enter(() => super.admitChannel(...args));
      }
    })(options.inbound);
  }

  private enter<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing)
      return Promise.reject(new ChannelError('channel_unavailable', 'Channels plugin is closed'));
    const task = Promise.resolve().then(work);
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task)).catch(() => {});
    return task;
  }

  start(): void {
    if (this.closing) throw new Error('Channels plugin is closed');
    if (this.timers.length) return;
    const scan = (
      phase: 'outbound' | 'reconcile',
      intervalMs: number,
      work: () => Promise<unknown>
    ) => {
      let running = false;
      const timer = setInterval(() => {
        if (running || this.closing) return;
        running = true;
        void this.enter(work)
          .catch((error: unknown) => {
            try {
              this.options.onError?.(phase, error);
            } catch {
              /* Diagnostics cannot own execution. */
            }
          })
          .finally(() => {
            running = false;
          });
      }, intervalMs);
      timer.unref();
      this.timers.push(timer);
    };
    if (this.options.dispatcher)
      scan('outbound', this.options.dispatcher.scanIntervalMs, () =>
        this.options.dispatcher!.dispatchDue()
      );
    if (this.options.reconciler)
      scan('reconcile', this.options.reconciler.scanIntervalMs, () =>
        this.options.reconciler!.reconcileOnce()
      );
  }

  /** Host/plugin callers retain their actor and run routing. All content uses
   * the durable outbox; no provider fetch is started by this admission. */
  send(request: OutboundEnqueueRequest): Promise<boolean> {
    return this.enter(() => {
      const outbound = this.options.inbound.outbound;
      if (!outbound)
        throw new ChannelError('channel_outbound_unavailable', 'Channel outbound is unavailable.');
      return outbound.enqueue(request);
    });
  }

  close(): Promise<void> {
    this.closing = true;
    for (const timer of this.timers) clearInterval(timer);
    this.closePromise ??= (async () => {
      await Promise.allSettled([...this.pending]);
      await this.options.closeLauncher?.();
      this.released = true;
    })();
    return this.closePromise;
  }
}

/** Resolve collaboration and other Cordis services on every activation. */
export function createChannelsPlugin(
  options: ChannelsPluginOptions | ((ctx: Context) => ChannelsPluginOptions)
): Plugin.Object {
  return {
    name: 'keeco-channels',
    inject: ['channelRegistry'],
    apply(ctx) {
      const resolved = typeof options === 'function' ? options(ctx) : options;
      const host = new ChannelsHost(ctx, resolved);
      ctx.effect(() => () => host.close(), 'channel-workers');
      host.start();
    }
  };
}
