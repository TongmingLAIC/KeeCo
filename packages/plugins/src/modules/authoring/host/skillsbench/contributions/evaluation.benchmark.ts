import {
  createSkillsBenchPlugin,
  skillsBenchConfigSchema,
  skillsBenchContribution
} from '@keeco/bench-skillsbench';
import type { BenchmarkProvider } from '../../../../../composition/slots/evaluation.benchmark.js';
import { benchmark } from './host.profile.js';

export default {
  order: 10,
  value: {
    name: benchmark.name,
    create(config) {
      return createSkillsBenchPlugin(
        skillsBenchContribution(skillsBenchConfigSchema.parse(config))
      );
    }
  } satisfies BenchmarkProvider
};
