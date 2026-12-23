import { pgSessionStore, createSessionsResourcePlugin } from '@keeco/plugins/sessions';
import type { WebNativeContribution } from '../../../composition/slots/web.native.js';

export default {
  order: 10,
  value: {
    packageKey: '@keeco/plugins/sessions',
    resource(pool) {
      return {
        name: this.packageKey,
        plugin: createSessionsResourcePlugin({
          service: pgSessionStore(pool),
          probe: async () => {
            await pool.query('SELECT id FROM sessions LIMIT 0');
          }
        })
      };
    }
  } satisfies WebNativeContribution
};
