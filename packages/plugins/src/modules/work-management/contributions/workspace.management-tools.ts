import type { ManagementTools } from '../../../composition/slots/workspace.management-tools.js';
import { workManagementSpecsFor, workManagementToolsFor } from '../specs.js';
const provider: ManagementTools = {
  specs: (domain) =>
    domain === 'session' || domain === 'project' ? workManagementSpecsFor(domain) : [],
  tools: (domain, resolve) =>
    domain === 'session' || domain === 'project' ? workManagementToolsFor(domain, resolve) : []
};
export default { order: 0, value: provider };
