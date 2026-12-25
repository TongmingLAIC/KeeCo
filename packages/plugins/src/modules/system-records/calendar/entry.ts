import { systemRecordsPlugins } from '../identity.js';
import { systemRecordsRelease } from '../release.js';

export const release = systemRecordsRelease(systemRecordsPlugins.calendar);
export default release.module!.plugin;
