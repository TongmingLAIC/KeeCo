import type { PersonalResource } from '../../../composition/slots/personal.resource.js';
import { createSessionsResourcePlugin } from '../entry.js';

const register: PersonalResource = ({ database, sessions }) => ({
  name: '@keeco/plugins/sessions',
  plugin: createSessionsResourcePlugin({
    service: sessions,
    probe: async () => {
      await database.query('SELECT id FROM sessions LIMIT 0');
    }
  })
});
export default { order: 20, value: register };
