export * from './index.js';
import { createTencentMeetingConnectionPlugin } from './index.js';
import { hostedPlugin } from '@keeco/plugin-metadata/host';
export default hostedPlugin('@keeco/plugins/tencent-meeting', createTencentMeetingConnectionPlugin);
