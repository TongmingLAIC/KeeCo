import { newEntityId } from '@keeco/ids';
import { Service, type Context } from '@keeco/cordis';
import type { PluginObject } from '@keeco/plugin-metadata';
import { z } from 'zod';
import type {
  MonitorSnapshot,
  RuntimeEvent,
  MonitorTimingSink,
  MonitorTimeline
} from '@keeco/contracts';
import { readMonitorPerformance, type MonitorPerformanceRequest } from './performance.js';
export * from './performance.js';
export * from './harness.js';
import { createDecisionSupervisor } from './decision-supervisor.js';
export { createDecisionSupervisor };

type Observation = Omit<RuntimeEvent, 'id' | 'sequence' | 'time'>;

declare module '@keeco/cordis' {
  interface Context {
    monitor: MonitorService;
  }
}

export const monitorConfigSchema = z.strictObject({
  capacity: z.number().int().min(1).max(10000).default(300).meta({
    title: '事件保留数量',
    description:
      '最多保留的内存诊断事件数，范围 1–10000，默认 300。超出后淘汰最早事件；不会改变持久审计或任务账本。'
  })
});
export type MonitorConfig = z.infer<typeof monitorConfigSchema>;

/** Diagnostic events are memory-only. Performance queries use the caller's authorized ledger. */
export class MonitorService extends Service {
  readonly instanceId = newEntityId();
  readonly decisions = createDecisionSupervisor((event) => this.record(event));
  private sequence = 0n;
  private events: RuntimeEvent[] = [];
  private listeners = new Set<() => void>();
  private evicted = 0;
  private listenerErrors = 0;
  private subscriptionsCleared = false;

  private capacity: number;
  private sink: MonitorTimingSink | undefined;

  attachTimingSink(sink: MonitorTimingSink) {
    this.sink = sink;
    return () => {
      if (this.sink === sink) this.sink = undefined;
    };
  }

  readonly timing: MonitorTimingSink = (point) => {
    try {
      this.sink?.(point);
    } catch {
      this.listenerErrors++;
    }
  };

  async timeline(read: (limit: number) => Promise<MonitorTimeline | null>) {
    return read(100);
  }

  performance(request: MonitorPerformanceRequest) {
    return readMonitorPerformance(request);
  }

  constructor(ctx: Context, config: MonitorConfig) {
    super(ctx, 'monitor');
    if (!Number.isInteger(config.capacity) || config.capacity < 1 || config.capacity > 10000)
      throw new Error('Invalid monitor capacity');
    this.capacity = config.capacity;
  }

  record(observation: Observation): void {
    this.sequence += 1n;
    const sequence = String(this.sequence);
    const event: RuntimeEvent = {
      ...observation,
      name: observation.name.slice(0, 120),
      component: observation.component.slice(0, 80),
      message: observation.message.slice(0, 500),
      id: `${this.instanceId}:${sequence}`,
      sequence,
      time: new Date().toISOString()
    };
    this.events.push(event);
    if (this.events.length > this.capacity) {
      this.events.shift();
      this.evicted += 1;
    }
    for (const listener of [...this.listeners]) {
      if (!this.listeners.has(listener)) continue;
      try {
        listener();
      } catch {
        this.listenerErrors += 1;
      }
    }
  }

  snapshot(): MonitorSnapshot {
    return {
      instanceId: this.instanceId,
      cursor: `${this.instanceId}:${this.sequence}`,
      retention: 'memory',
      capacity: this.capacity,
      evicted: this.evicted,
      listenerErrors: this.listenerErrors,
      events: this.events.map((event) => ({ ...event }))
    };
  }

  subscribe(listener: () => void): () => void {
    if (this.listeners.size >= 32) throw new Error('Monitor subscriber limit reached');
    this.subscriptionsCleared = false;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Actual release of observer registrations; called from the plugin effect, not by consumers. */
  clearSubscriptions(): number {
    const dropped = this.listeners.size;
    this.listeners.clear();
    this.subscriptionsCleared = true;
    return dropped;
  }

  get subscriptionsReleased(): boolean {
    return this.subscriptionsCleared;
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }
}

export const monitorPlugin: PluginObject<MonitorConfig> = {
  name: 'keeco-monitor',
  provide: 'monitor',
  Config: monitorConfigSchema,
  ConfigSchema: z.toJSONSchema(monitorConfigSchema, { io: 'input' }),
  apply(ctx, config) {
    const service = new MonitorService(ctx, config);
    ctx.effect(() => {
      service.record({
        layer: 'L4',
        level: 'info',
        component: 'monitor',
        name: 'monitor.activated',
        message: 'Monitor plugin activated through official Cordis lifecycle'
      });
      return () => {
        const dropped = service.clearSubscriptions();
        service.record({
          layer: 'L4',
          level: dropped ? 'warn' : 'info',
          component: 'monitor',
          name: 'monitor.released',
          message:
            dropped > 0
              ? `Monitor plugin released; dropped ${dropped} unsubscriberd observer(s)`
              : 'Monitor plugin released; observer subscriptions cleared'
        });
      };
    }, 'keeco-monitor-observers');
  }
};

// The same Cordis implementation is safe to instantiate in an isolated session.
monitorPlugin.session = { plugin: { ...monitorPlugin }, config: { capacity: 300 } };
