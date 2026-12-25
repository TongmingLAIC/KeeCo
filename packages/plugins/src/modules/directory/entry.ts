export * from './index.js';
import { createDirectoryPlugin } from './index.js';
import { hostedPlugin } from '@keeco/plugin-metadata/host';
import { directorySession } from './plugin.js';
export default {
  ...hostedPlugin('@keeco/plugins/directory', createDirectoryPlugin),
  session: directorySession
};
