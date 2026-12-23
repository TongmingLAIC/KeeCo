import type { Pool } from 'pg';
import { postgresEngine } from '@keeco/storage';
import {
  BenchmarkRegistry,
  EvaluationService,
  SqlEvaluationStore,
  createBenchmarkRegistryPlugin,
  createEvaluationPlugin
} from '@keeco/evaluation';
import contributions, {
  type BenchmarkProvider
} from '@keeco/plugins/composition/bindings/evaluation.benchmark';

const providers: readonly (BenchmarkProvider & { key: string })[] = contributions;

/** Same assembly in API and worker. Configuration is host-owned, never a tool argument. */
export function createSkillEvaluationComposition(
  pool: Pool,
  config?: Readonly<Record<string, unknown>>
) {
  const registry = new BenchmarkRegistry();
  const service = new EvaluationService(
    registry,
    new SqlEvaluationStore(postgresEngine(pool, { detached: true }))
  );
  return {
    service,
    registrations: [
      { name: '@keeco/evaluation/registry', plugin: createBenchmarkRegistryPlugin(registry) },
      { name: '@keeco/evaluation', plugin: createEvaluationPlugin(service) },
      ...providers.flatMap(({ key, name, create }) =>
        config?.[key] ? [{ name, plugin: create(config[key]) }] : []
      )
    ]
  };
}
