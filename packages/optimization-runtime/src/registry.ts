import { sessionCapabilityModule, type PluginObject } from '@keeco/plugin-metadata';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import {
  OptimizationError,
  optimizationDigest,
  type OptimizationPin,
  type OptimizationStrategy
} from './types.js';

export class OptimizationRegistry {
  private current = new Map<string, OptimizationStrategy>();
  private versions = new Map<string, OptimizationStrategy>();
  private recovery?: ((pin: OptimizationPin) => Promise<OptimizationStrategy>) | undefined;
  setRecovery(recovery: (pin: OptimizationPin) => Promise<OptimizationStrategy>) {
    this.recovery = recovery;
  }
  async ensure(kind: string, pin: OptimizationPin) {
    if (!this.current.has(kind)) throw new OptimizationError('optimizer_disabled');
    const key = optimizationDigest(pin);
    if (!this.versions.has(key) && this.recovery) {
      const strategy = await this.recovery(pin);
      if (strategy.kind !== kind || optimizationDigest(strategy.pin) !== key)
        throw new OptimizationError('optimizer_version_unavailable');
      this.versions.set(key, strategy);
    }
    return this.resolve(kind, pin);
  }
  register(strategy: OptimizationStrategy): () => void {
    this.current.set(strategy.kind, strategy);
    this.versions.set(optimizationDigest(strategy.pin), strategy);
    return () => {
      if (this.current.get(strategy.kind) === strategy) this.current.delete(strategy.kind);
    };
  }
  list() {
    return [...this.current.values()];
  }
  resolve(kind: string, pin?: OptimizationPin): OptimizationStrategy {
    if (!this.current.has(kind)) throw new OptimizationError('optimizer_disabled');
    const strategy = pin ? this.versions.get(optimizationDigest(pin)) : this.current.get(kind);
    if (!strategy || strategy.kind !== kind)
      throw new OptimizationError('optimizer_version_unavailable');
    return strategy;
  }
}
declare module '@keeco/cordis' {
  interface Context {
    optimizationRegistry: OptimizationRegistryHost;
  }
}
export class OptimizationRegistryHost extends Service {
  constructor(
    ctx: Context,
    readonly registry: OptimizationRegistry,
    readonly register: OptimizationRegistry['register'] = registry.register.bind(registry)
  ) {
    super(ctx, 'optimizationRegistry');
  }
}
export function createOptimizationRegistryPlugin(
  registry: OptimizationRegistry,
  register?: OptimizationRegistry['register']
): Plugin.Object {
  return {
    name: 'keeco-optimization-registry',
    apply(ctx) {
      new OptimizationRegistryHost(ctx, registry, register);
    }
  };
}

export function createOptimizationContributionPlugin(
  key: string,
  contribution: OptimizationStrategy
): PluginObject {
  const prefix = contribution.command.replaceAll('-', '_');
  return {
    name: 'keeco-' + key,
    session: sessionCapabilityModule(
      key + '-session',
      ['catalog', 'read', 'record_requirements', 'configure'].map((op) => prefix + '_' + op),
      [prefix + '_catalog', prefix + '_configure']
    ),
    inject: ['optimizationRegistry'],
    apply(ctx) {
      ctx.effect(() => ctx.optimizationRegistry.register(contribution), key + '-contribution');
    }
  };
}
