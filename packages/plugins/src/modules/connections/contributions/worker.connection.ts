import type { WorkerConnectionProvider } from '../../../composition/slots/worker.connection.js';
import { mountWorkerConnections } from '../capabilities/worker.connections.js';
export default { order: 10, value: mountWorkerConnections satisfies WorkerConnectionProvider };
