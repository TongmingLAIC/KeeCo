import { parentPort, workerData } from 'node:worker_threads';
import { installedBrowserEnvironment } from './backend-supervisor.js';

const environment = installedBrowserEnvironment(workerData);
parentPort?.postMessage(environment.PLAYWRIGHT_BROWSERS_PATH ?? null);
