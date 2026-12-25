import { projectFilePathSchema } from '@keeco/contracts';
import type { ResourcePolicy } from '../../../composition/resource-policy.js';

export default {
  order: 0,
  value: {
    module: 'data',
    dependencies: {
      'data.ingest'(args) {
        if (args['projectPath'] === undefined) return [];
        const path = projectFilePathSchema.parse(args['projectPath']);
        return [{ capability: 'workspace.files.read', arguments: { path } }];
      }
    }
  } satisfies ResourcePolicy
};
