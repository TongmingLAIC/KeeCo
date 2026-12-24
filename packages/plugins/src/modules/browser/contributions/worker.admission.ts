import type { WorkerAdmission } from '../../../composition/slots/worker.admission.js';
import { BROWSER_TOOL_WHITELIST } from '../index.js';
const required: WorkerAdmission = (host) =>
  host.browserUse && host.artifacts && host.database
    ? BROWSER_TOOL_WHITELIST.map((tool) => tool.id)
    : [];
export default { order: 10, value: required };
