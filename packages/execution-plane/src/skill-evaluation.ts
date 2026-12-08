import type { Pool } from 'pg';
import { postgresEngine } from '@keeco/storage';
import {
  BenchmarkRegistry,
  EvaluationService,
  SqlEvaluationStore,
  createBenchmarkRegistryPlugin,
  createEvaluationPlugin
} from '@keeco/evaluation';
import {
  createSkillsBenchPlugin,
  skillsBenchConfigSchema,
  skillsBenchContribution
} from '@keeco/bench-skillsbench';
/** Same assembly in API and worker. Configuration is host-owned, never a tool argument. */
export function createSkillEvaluationComposition(pool: Pool, config?: { skillsbench?: unknown }) {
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
      ...(config?.skillsbench
        ? [
            {
              name: '@keeco/bench-skillsbench',
              plugin: createSkillsBenchPlugin(
                skillsBenchContribution(skillsBenchConfigSchema.parse(config.skillsbench))
              )
            }
          ]
        : [])
    ]
  };
}
