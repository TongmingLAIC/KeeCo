import type { BuiltinToolContribution } from '../../types.js';
import { sessionManagementTools } from '../index.js';
import type { ManagementPort } from '../../../composition/workspace-management.js';

type Options = { session: () => { management?: ManagementPort } | null };

export default {
  order: 60,
  value: {
    create(options: Options): BuiltinToolContribution[] {
      return sessionManagementTools(() => options.session()?.management);
    }
  }
};
