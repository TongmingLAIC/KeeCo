import type { BuiltinToolContribution } from '../../types.js';
import { gitTools } from '../tools.js';

type Options = { session: Parameters<typeof gitTools>[0] };

export default {
  order: 80,
  value: {
    create(options: Options): BuiltinToolContribution[] {
      return gitTools(options.session);
    }
  }
};
