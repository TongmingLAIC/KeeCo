import type { Plugin } from '@keeco/cordis';
export interface OptimizerProvider<
  Host,
  OptimizationKind extends string,
  OptimizationStrategy,
  OptimizationTarget
> {
  name: string;
  kind: OptimizationKind;
  factory: string;
  create(): OptimizationStrategy;
  plugin(strategy: OptimizationStrategy): Plugin.Object;
  target(host: Host): OptimizationTarget;
}
