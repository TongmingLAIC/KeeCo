import type { WorkerAdmission } from '../../../composition/slots/worker.admission.js';
import { COMPUTER_TOOL_WHITELIST } from '../index.js';
const required: WorkerAdmission = (host) =>
  host.computerUse && host.artifacts ? COMPUTER_TOOL_WHITELIST.map((tool) => tool.id) : [];
export default { order: 20, value: required };
