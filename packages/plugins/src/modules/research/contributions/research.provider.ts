import type { ResearchProvider } from '../../../composition/slots/research.provider.js';
import { ResearchTools, researchToolDefinitions } from '../tools.js';
const value: ResearchProvider = {
  open: (options) => new ResearchTools(options),
  definitions: researchToolDefinitions
};
export default { order: 0, value };
