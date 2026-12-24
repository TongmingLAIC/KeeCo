import type { BuiltinToolContribution } from '../../types.js';
import { skillTools } from '../index.js';

type Options = { skills: Parameters<typeof skillTools>[0] };

export default {
  order: 40,
  value: {
    create(options: Options): BuiltinToolContribution[] {
      return skillTools(options.skills);
    }
  }
};
