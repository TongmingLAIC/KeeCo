import type { PersonalResource } from '../../../composition/slots/personal.resource.js';
import { createProjectsResourcePlugin } from '../entry.js';

const register: PersonalResource = ({ database, projects }) => ({
  name: '@keeco/plugins/projects',
  plugin: createProjectsResourcePlugin({
    service: projects,
    probe: async () => {
      await database.query('SELECT id FROM projects LIMIT 0');
    }
  })
});
export default { order: 10, value: register };
