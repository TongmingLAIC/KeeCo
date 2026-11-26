import { Service, type Context, type Plugin } from '@keeco/cordis';
import {
  EvaluationError,
  evaluationDigest,
  type BenchmarkContribution,
  type BenchmarkPin
} from './types.js';
export class BenchmarkRegistry {
  private current = new Map<string, BenchmarkContribution>();
  private versions = new Map<string, BenchmarkContribution>();
  private recovery?: (key: string, pin: BenchmarkPin) => Promise<BenchmarkContribution>;
  setRecovery(recovery: NonNullable<BenchmarkRegistry['recovery']>) {
    this.recovery = recovery;
  }
  register(contribution: BenchmarkContribution): () => void {
    const previous = this.current.get(contribution.key);
    if (previous && previous.pin.plugin !== contribution.pin.plugin)
      throw new EvaluationError('benchmark_owner_conflict');
    const version = evaluationDigest(contribution.pin);
    if (this.versions.has(version) && this.versions.get(version) !== contribution)
      throw new EvaluationError('benchmark_pin_conflict');
    this.current.set(contribution.key, contribution);
    this.versions.set(version, contribution);
    return () => {
      if (this.current.get(contribution.key) === contribution)
        this.current.delete(contribution.key);
    };
  }
  list() {
    return [...this.current.values()];
  }
  async ensure(key: string, pin: BenchmarkPin) {
    const active = this.current.get(key);
    if (!active) throw new EvaluationError('benchmark_disabled');
    if (active.pin.plugin !== pin.plugin)
      throw new EvaluationError('benchmark_version_unavailable');
    const digest = evaluationDigest(pin);
    if (!this.versions.has(digest) && this.recovery) {
      const restored = await this.recovery(key, pin);
      if (this.current.get(key)?.pin.plugin !== active.pin.plugin)
        throw new EvaluationError('benchmark_disabled');
      if (restored.key !== key || evaluationDigest(restored.pin) !== digest)
        throw new EvaluationError('benchmark_version_unavailable');
      this.versions.set(digest, restored);
    }
    const result = this.versions.get(digest);
    if (!result || result.key !== key) throw new EvaluationError('benchmark_version_unavailable');
    return result;
  }
}
declare module '@keeco/cordis' {
  interface Context {
    benchmarkRegistry: BenchmarkRegistryHost;
  }
}
export class BenchmarkRegistryHost extends Service {
  constructor(
    ctx: Context,
    readonly registry: BenchmarkRegistry
  ) {
    super(ctx, 'benchmarkRegistry');
  }
}
export function createBenchmarkRegistryPlugin(registry: BenchmarkRegistry): Plugin.Object {
  return {
    name: 'keeco-benchmark-registry',
    apply(ctx) {
      new BenchmarkRegistryHost(ctx, registry);
    }
  };
}
