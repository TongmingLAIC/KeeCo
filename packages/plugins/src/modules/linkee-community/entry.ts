export * from './index.js';
import { createLinkeeCommunityPlugin } from './index.js';
import { hostedPlugin } from '@keeco/plugin-metadata/host';
export default hostedPlugin('@keeco/plugins/linkee-community', createLinkeeCommunityPlugin);
