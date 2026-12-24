import * as projects from '@keeco/plugins/projects/client/projectApi';
export default { value: () => projects.announceProjectsChanged() };
