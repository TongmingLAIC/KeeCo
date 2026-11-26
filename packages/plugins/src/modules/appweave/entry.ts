export * from './index.js';
import { createAppWeavePlugin } from './index.js';
import { hostedPlugin } from '@keeco/plugin-metadata/host';
export default hostedPlugin('@keeco/plugins/appweave', createAppWeavePlugin);
