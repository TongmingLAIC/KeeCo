import type { WorkerAdmission } from '../../../composition/slots/worker.admission.js';

const required: WorkerAdmission = (host) => (host.database ? ['skill.list_installed'] : []);
export default { order: 0, value: required };
