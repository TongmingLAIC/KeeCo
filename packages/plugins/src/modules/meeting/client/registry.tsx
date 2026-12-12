import { Service, type Context, type Plugin } from '@keeco/cordis';

export type MeetingUIModule = typeof import('./surfaces');
export interface MeetingUIContribution {
  pluginKey: string;
  version: string;
  contractVersion: 1;
  load: () => Promise<MeetingUIModule>;
}
export interface MeetingUIBinding extends MeetingUIContribution {
  generation: number;
  assertActive(): void;
  acquire(close: (beforeDeactivate?: boolean) => Promise<void>): () => void;
  prepareDeactivation(): Promise<() => void>;
}
declare module '@keeco/cordis' {
  interface Context {
    meetingSurfaces: MeetingUIRegistry;
  }
}

/** Capture lease compatibility registry. Rendering is registered exclusively through ctx.slots. */
export class MeetingUIRegistry extends Service {
  private entry?: MeetingUIBinding;
  private generation = 0;
  private listeners = new Set<() => void>();
  snapshot = () => this.entry;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(entry: MeetingUIBinding | undefined) {
    this.entry = entry;
    for (const listener of this.listeners) listener();
  }
  constructor(ctx: Context) {
    super(ctx, 'meetingSurfaces');
  }
  register(ctx: Context, contribution: MeetingUIContribution) {
    if (contribution.contractVersion !== 1) throw new Error('Unsupported meeting UI contract');
    if (
      !contribution.pluginKey ||
      !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(contribution.version)
    )
      throw new Error('Meeting UI requires an explicit version');
    if (this.entry?.pluginKey !== undefined && this.entry.pluginKey !== contribution.pluginKey)
      throw new Error('Meeting UI already has an owner');
    if (this.entry?.version === contribution.version)
      throw new Error('Meeting UI version already registered');
    let active = true;
    let suspensions = 0;
    const leases = new Set<(beforeDeactivate?: boolean) => Promise<void>>();
    const assertActive = () => {
      if (!active || suspensions) throw new Error('友声暂不可用，请稍后重试。');
    };
    const binding: MeetingUIBinding = Object.freeze({
      ...contribution,
      generation: ++this.generation,
      assertActive,
      prepareDeactivation: async () => {
        suspensions++;
        const pending = [...leases];
        if (this.entry === binding) this.publish(undefined);
        const restore = () => {
          suspensions--;
          if (active && !suspensions) this.publish(binding);
        };
        try {
          const results = await Promise.allSettled(pending.map(async (close) => close(true)));
          const errors = results.filter((result) => result.status === 'rejected');
          if (errors.length)
            throw new AggregateError(
              errors.map((result) => result.reason),
              'Recording cleanup failed'
            );
          return restore;
        } catch (error) {
          restore();
          throw error;
        }
      },
      acquire(close: (beforeDeactivate?: boolean) => Promise<void>) {
        assertActive();
        leases.add(close);
        return () => {
          leases.delete(close);
        };
      }
    });
    return ctx.effect(() => {
      this.publish(binding);
      return async () => {
        active = false;
        // Capture leases before publishing: React may release subscriptions immediately.
        const pending = [...leases];
        if (this.entry === binding) this.publish(undefined);
        const results = await Promise.allSettled(
          pending.map(async (close) => {
            await close();
            leases.delete(close);
          })
        );
        const errors = results.filter((result) => result.status === 'rejected');
        if (errors.length)
          throw new AggregateError(
            errors.map((result) => result.reason),
            'Meeting UI cleanup failed'
          );
      };
    });
  }
  resolve(): MeetingUIBinding {
    if (!this.entry) throw new Error('友声暂不可用，请稍后重试。');
    this.entry.assertActive();
    return this.entry;
  }
}
export function createMeetingUIPlugin(contribution: MeetingUIContribution): Plugin.Object {
  return {
    name: 'keeco-meeting-ui',
    inject: ['meetingSurfaces'],
    apply(ctx) {
      ctx.meetingSurfaces.register(ctx, contribution);
    }
  };
}
