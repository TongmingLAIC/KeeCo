import type { BuiltinToolContribution } from '../../types.js';
import { websearchTools } from '../index.js';

type Options = { web?: Parameters<typeof websearchTools>[0] };

export default {
  order: 30,
  value: {
    create(options: Options): BuiltinToolContribution[] {
      return options.web ? websearchTools(options.web) : [];
    }
  }
};
