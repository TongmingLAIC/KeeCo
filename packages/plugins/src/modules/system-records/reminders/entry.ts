import { systemRecordsPlugins } from '../identity.js';
import { systemRecordsRelease } from '../release.js';

export const release = systemRecordsRelease(systemRecordsPlugins.reminders);
export default release.module!.plugin;
