import type { BuiltinToolContribution } from '../../types.js';
import { memoryTools } from '../index.js';

type Options = { memory: Parameters<typeof memoryTools>[0] };

export default {
  order: 20,
  value: {
    create(options: Options): BuiltinToolContribution[] {
      return memoryTools(options.memory);
    }
  }
};
