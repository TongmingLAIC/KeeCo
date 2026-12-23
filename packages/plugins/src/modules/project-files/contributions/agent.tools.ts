import type { BuiltinToolContribution } from '../../types.js';
import { projectProcessNativeTools } from '../tools.js';

type Options = { session: Parameters<typeof projectProcessNativeTools>[0] };

export default {
  order: 100,
  value: {
    create(options: Options): BuiltinToolContribution[] {
      return projectProcessNativeTools(options.session);
    }
  }
};
