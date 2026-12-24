import { pgProjects } from '@keeco/session';
import { createProjectsResourcePlugin } from '@keeco/plugins/projects';
import type { WebNativeContribution } from '../../../composition/slots/web.native.js';

export default {
  order: 20,
  value: {
    packageKey: '@keeco/plugins/projects',
    resource(pool) {
      return {
        name: this.packageKey,
        plugin: createProjectsResourcePlugin({
          service: pgProjects(pool),
          probe: async () => {
            await pool.query('SELECT id FROM projects LIMIT 0');
          }
        })
      };
    }
  } satisfies WebNativeContribution
};
