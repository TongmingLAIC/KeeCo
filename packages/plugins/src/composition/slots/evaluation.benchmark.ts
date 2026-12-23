import type { Plugin } from '@keeco/cordis';

export interface BenchmarkProvider {
  name: string;
  create(config: unknown): Plugin.Object;
}
