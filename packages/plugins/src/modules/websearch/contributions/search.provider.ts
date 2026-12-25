import type { SearchProvider } from '../../../composition/slots/search.provider.js';
import { webSearchRegistration } from '../capabilities/websearch.registration.js';
import { websearchTools } from '../tools.js';
const value: SearchProvider = { register: webSearchRegistration, tools: websearchTools };
export default { order: 0, value };
